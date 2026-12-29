import { RokBotAppPackageSchema, type RokBotAppPackage } from '@rokbot/protocol';
import { HttpError } from '../../util/http.js';
import type { ExtendedInstalledConnector } from './records.js';

// Only fields that are portable between installations belong in a package.
type PackageConnector = Partial<Pick<ExtendedInstalledConnector,
  'id' | 'catalogId' | 'name' | 'kind' | 'url' | 'enabled' | 'config' | 'tools'
>> & { category?: string };

export function exportConnectorPackage(
  list: ExtendedInstalledConnector[],
): RokBotAppPackage & { connectorConfigs?: Record<string, unknown>[] } {
  const first = list[0];
  return {
    id: first?.id ?? 'rokbot-connectors-bundle',
    name: first?.name ?? 'RokBot Connectors Export',
    version: '1.0.0',
    description: `Exported ${list.length} RokBot connector(s)`,
    category: first?.category ?? 'custom',
    connectors: list.map((c) => c.catalogId ?? c.id),
    skills: [],
    permissions: [],
    hasUi: false,
    installed: true,
    enabled: true,
    connectorConfigs: list.map((c) => ({
      id: c.id,
      catalogId: c.catalogId,
      name: c.name,
      kind: c.kind,
      category: c.category,
      url: c.url,
      enabled: c.enabled,
      config: c.config,
      tools: c.tools,
    })),
  };
}

export function importConnectorPackage(
  raw: unknown,
  install: (input: PackageConnector) => ExtendedInstalledConnector,
): { ok: true; imported: ExtendedInstalledConnector[] } {
  const parsed = RokBotAppPackageSchema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(400, `Invalid rokbot-app package: ${parsed.error.issues[0]?.message ?? 'schema error'}`);
  }
  const pkg = parsed.data as RokBotAppPackage & { connectorConfigs?: Record<string, unknown>[] };
  const imported: ExtendedInstalledConnector[] = [];

  if (Array.isArray(pkg.connectorConfigs) && pkg.connectorConfigs.length > 0) {
    for (const item of pkg.connectorConfigs) {
      imported.push(
        install({
          id: typeof item.id === 'string' ? item.id : undefined,
          catalogId: typeof item.catalogId === 'string' ? item.catalogId : undefined,
          name: typeof item.name === 'string' ? item.name : undefined,
          kind: typeof item.kind === 'string' ? item.kind : undefined,
          category: typeof item.category === 'string' ? item.category : undefined,
          url: typeof item.url === 'string' ? item.url : undefined,
          enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
          config: item.config && typeof item.config === 'object' ? (item.config as Record<string, unknown>) : undefined,
          tools: Array.isArray(item.tools) ? (item.tools as ExtendedInstalledConnector['tools']) : undefined,
        }),
      );
    }
  } else if (pkg.connectors.length > 0) {
    for (const cid of pkg.connectors) {
      imported.push(install({ catalogId: cid, id: cid }));
    }
  } else {
    imported.push(
      install({
        id: pkg.id,
        name: pkg.name,
        kind: pkg.entryUrl ? 'mcp-http' : 'app',
        category: pkg.category ?? 'custom',
        url: pkg.entryUrl,
        enabled: pkg.enabled,
      }),
    );
  }

  return { ok: true, imported };
}
