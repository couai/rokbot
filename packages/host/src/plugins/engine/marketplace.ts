import type { FetchLike } from '../../kernel/providers/types.js';
import type { HostDatabase } from '../../storage/db.js';
import { BUILTIN_PLUGIN_CATALOG } from '../catalog.js';
import { compareSemver, fetchRemoteRegistryItems, type RemoteRegistryEntry } from '../hot-plug.js';
import { PLUGIN_CATEGORIES, type InstalledPluginRecord, type MarketplacePluginItem } from '../types.js';
import { defaultConfigFromSchema } from './records.js';

export function listMarketplace(
  db: HostDatabase,
  listInstalled: () => InstalledPluginRecord[],
  query: string,
  category: string,
): {
  items: MarketplacePluginItem[];
  registries: unknown[];
  categories: string[];
} {
  const q = query.trim().toLowerCase();
  const cat = category.trim().toLowerCase();
  const installedMap = new Map(listInstalled().map((p) => [p.id, p]));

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
        manifest.ui?.entry ||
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

  const registries = db.getJsonScope<unknown[]>('plugin_registries', []);
  return {
    items,
    registries,
    categories: ['all', ...PLUGIN_CATEGORIES],
  };
}

export async function listMarketplaceWithRemote(
  db: HostDatabase,
  fetchImpl: FetchLike,
  listInstalled: () => InstalledPluginRecord[],
  base: ReturnType<typeof listMarketplace>,
  query: string,
  category: string,
  opts: { allowLocalHttp?: boolean },
) {
  const registries = db.getJsonScope<RemoteRegistryEntry[]>('plugin_registries', []);
  if (!Array.isArray(registries) || registries.length === 0) {
    return { ...base, errors: [] };
  }
  const q = query.trim().toLowerCase();
  const cat = category.trim().toLowerCase();
  const installedMap = new Map(listInstalled().map((p) => [p.id, p]));
  const { items: remoteItems, errors } = await fetchRemoteRegistryItems(registries, {
    fetchImpl,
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
