import type { FetchLike } from '../../kernel/providers/types.js';
import type { HostDatabase } from '../../storage/db.js';
import { badRequest, forbidden, notFound } from '../../util/http.js';
import { AGY_REMOTE_PLUGIN_ID, invalidateAgyUpstreamCache } from '../agy-remote.js';
import { BUILTIN_PLUGIN_MAP } from '../catalog.js';
import {
  fetchAndVerifyRemoteBundle,
  fetchRemoteRegistryItems,
  installBundleToDisk,
  type RemotePluginBundle,
  type RemoteRegistryEntry,
} from '../hot-plug.js';
import { validatePluginManifest, type InstalledPluginRecord, type PluginManifest } from '../types.js';

interface InstallInput {
  pluginId?: string;
  manifest?: unknown;
  config?: Record<string, unknown>;
  machineId?: string;
}

export interface ManifestInstallOptions {
  source: 'marketplace' | 'custom';
  config?: Record<string, unknown>;
  enabled?: boolean;
  machineId?: string;
}

type UpsertManifest = (manifest: PluginManifest, opts: ManifestInstallOptions) => InstalledPluginRecord;

export async function installRemoteOrBundlePlugin(
  host: {
    db: HostDatabase;
    getFetchImpl(): FetchLike;
    installPlugin(input: InstallInput): InstalledPluginRecord;
    upsertManifestPlugin: UpsertManifest;
  },
  input: InstallInput & {
    bundle?: RemotePluginBundle;
    registryUrl?: string;
    allowBuiltinOverride?: boolean;
  },
  opts: { allowLocalHttp?: boolean },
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
      dataDir: host.db.dataDir,
      pluginId: normalized.id,
      manifest: normalized as unknown as Record<string, unknown>,
      files: input.bundle.files,
      registryUrl: input.registryUrl ?? null,
    });
    const rec = host.upsertManifestPlugin(normalized, {
      source: 'custom',
      config: input.config,
      machineId: input.machineId,
    });
    if (normalized.id === AGY_REMOTE_PLUGIN_ID) invalidateAgyUpstreamCache();
    return rec;
  }

  const pluginId = String(input.pluginId ?? '').trim().toLowerCase();
  if (!pluginId || input.manifest !== undefined) {
    return host.installPlugin(input);
  }
  if (pluginId === 'cua-driver' && !allowOverride) {
    return host.installPlugin(input);
  }

  const registries = host.db.getJsonScope<RemoteRegistryEntry[]>('plugin_registries', []);
  const { items: remoteItems } = await fetchRemoteRegistryItems(registries, {
    fetchImpl: host.getFetchImpl(),
    allowLocalHttp: opts.allowLocalHttp,
  });
  const match = remoteItems.find((i) => i.id === pluginId);
  if (!match) {
    if (BUILTIN_PLUGIN_MAP.has(pluginId) || pluginId === 'cua-driver') {
      return host.installPlugin(input);
    }
    throw notFound(`unknown marketplace plugin: ${pluginId}`);
  }
  if (!allowOverride && BUILTIN_PLUGIN_MAP.has(pluginId)) {
    return host.installPlugin(input);
  }
  const bundle =
    match.bundle?.manifest && Array.isArray(match.bundle.files)
      ? match.bundle
      : match.bundleUrl
        ? await fetchAndVerifyRemoteBundle({
            bundleUrl: match.bundleUrl,
            expectedSha256: match.sha256,
            fetchImpl: host.getFetchImpl(),
            allowLocalHttp: opts.allowLocalHttp,
          })
        : null;
  if (!bundle) {
    throw badRequest(`Plugin "${pluginId}" does not contain an installable bundle`);
  }
  const normalized = validatePluginManifest(
    {
      ...bundle.manifest,
      category: bundle.manifest.category ?? match.category ?? 'productivity',
    },
    { allowBuiltinId: allowOverride },
  );
  if (!allowOverride && (normalized.id === 'cua-driver' || BUILTIN_PLUGIN_MAP.has(normalized.id))) {
    throw forbidden(`Built-in plugin "${normalized.id}" override is disabled`);
  }
  if (normalized.id !== pluginId) {
    throw badRequest(`Plugin bundle id "${normalized.id}" does not match requested plugin "${pluginId}"`);
  }
  await installBundleToDisk({
    dataDir: host.db.dataDir,
    pluginId: normalized.id,
    manifest: normalized as unknown as Record<string, unknown>,
    files: bundle.files,
    registryUrl: match.registryUrl,
  });
  const rec = host.upsertManifestPlugin(normalized, {
    source: 'custom',
    config: input.config,
    machineId: input.machineId,
  });
  if (normalized.id === AGY_REMOTE_PLUGIN_ID) invalidateAgyUpstreamCache();
  return rec;
}

export function writeManifestPlugin(
  db: HostDatabase,
  manifest: PluginManifest,
  opts: ManifestInstallOptions,
  mergedConfig: Record<string, unknown>,
  now: number,
  createdAtMs: number,
): void {
  const hasUi = Boolean(
    manifest.ui?.panelHtml ||
      manifest.ui?.entry ||
      manifest.ui?.workbenchTabs?.length ||
      manifest.ui?.slots?.length ||
      (manifest.ui?.themeTokens && Object.keys(manifest.ui.themeTokens).length > 0),
  );
  const enabled = opts.enabled !== false ? 1 : 0;
  const thirdParty = opts.source === 'custom' ? 1 : 0;

  db.db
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
      createdAtMs,
    );
}

export function installPlugin(
  host: {
    db: HostDatabase;
    getInstalled(pluginId: string): InstalledPluginRecord | null;
    emitPluginEvent(payload: unknown): void;
    upsertManifestPlugin: UpsertManifest;
  },
  input: InstallInput,
): InstalledPluginRecord {
  if (input.manifest !== undefined) {
    const manifest = validatePluginManifest(input.manifest);
    return host.upsertManifestPlugin(manifest, {
      source: 'marketplace',
      config: input.config,
      machineId: input.machineId,
    });
  }

  const pluginId = String(input.pluginId ?? '').trim();
  if (!pluginId) throw badRequest('pluginId or manifest is required');

  if (pluginId === 'cua-driver') {
    // Backward compatibility for legacy clients: computer control is now built-in.
    host.db.setJsonScope('computer_control', { enabled: true });
    try {
      host.db.db
        .prepare('UPDATE plugins SET enabled = 1, running = 1, updated_at_ms = ? WHERE id = ?')
        .run(Date.now(), 'cua-driver');
    } catch {
      // ignore if legacy row absent
    }
    const existing = host.getInstalled('cua-driver');
    host.emitPluginEvent({ type: 'installed', ok: true, pluginId, installed: pluginId });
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

  return host.upsertManifestPlugin(catalogManifest, {
    source: 'marketplace',
    config: input.config,
    machineId: input.machineId,
  });
}
