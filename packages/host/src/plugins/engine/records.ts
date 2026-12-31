import { badRequest } from '../../util/http.js';
import { BUILTIN_PLUGIN_MAP } from '../catalog.js';
import { compareSemver } from '../hot-plug.js';
import type { I18nText, InstalledPluginRecord, PluginManifest } from '../types.js';

export function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function defaultConfigFromSchema(manifest: PluginManifest): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of manifest.configSchema ?? []) {
    if (field.defaultValue !== undefined) {
      out[field.key] = field.defaultValue;
    }
  }
  return out;
}

function isCompleteManifestPayload(raw: Record<string, unknown> | null | undefined): boolean {
  if (!raw || typeof raw.id !== 'string' || raw.id.trim().length === 0) return false;
  return (
    raw.name != null ||
    (typeof raw.version === 'string' && raw.version.trim().length > 0) ||
    Boolean(raw.ui) ||
    (Array.isArray(raw.tools) && raw.tools.length > 0) ||
    (Array.isArray(raw.permissions) && raw.permissions.length > 0) ||
    (Array.isArray(raw.deepLinks) && raw.deepLinks.length > 0) ||
    Boolean(raw.promptInstructions)
  );
}

export function mapPluginRow(row: Record<string, unknown>): InstalledPluginRecord {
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

  const rawManifestComplete = isCompleteManifestPayload(rawManifest);
  const isBrokenBuiltinShell = Boolean(catalogManifest && source !== 'custom' && !rawManifestComplete);

  const rawVersion =
    rawManifest && typeof rawManifest.version === 'string' ? rawManifest.version.trim() : '';
  const useOfficialCatalogManifest =
    source !== 'custom' &&
    !row.third_party &&
    Boolean(catalogManifest) &&
    (!rawVersion || compareSemver(rawVersion, catalogManifest!.version) <= 0);
  const manifest: PluginManifest | null =
    useOfficialCatalogManifest || isBrokenBuiltinShell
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
    Boolean(
      manifest?.ui?.panelHtml ||
        manifest?.ui?.entry ||
        manifest?.ui?.workbenchTabs?.length ||
        manifest?.ui?.slots?.length ||
        (manifest?.ui?.themeTokens && Object.keys(manifest.ui.themeTokens).length > 0),
    );

  return {
    id,
    name: id === 'cua-driver' ? fallbackName : nameI18n.en,
    nameI18n,
    description: id === 'cua-driver' ? fallbackDesc : descriptionI18n.en,
    descriptionI18n,
    icon: String(row.icon ?? manifest?.icon ?? 'puzzle'),
    category: String(row.category ?? manifest?.category ?? 'general'),
    version: String(
      (isBrokenBuiltinShell || useOfficialCatalogManifest) && catalogManifest
        ? catalogManifest.version
        : (row.version ?? manifest?.version ?? '1.0.0'),
    ),
    author: manifest?.author ?? (id === 'cua-driver' ? 'RokBot Official' : 'Community'),
    experimental: Boolean(row.experimental),
    thirdParty: isBrokenBuiltinShell ? false : Boolean(row.third_party),
    removable: row.removable !== undefined ? Boolean(row.removable) : id !== 'cua-driver',
    enabled: Boolean(row.enabled),
    available: row.available !== undefined ? Boolean(row.available) : true,
    running: Boolean(row.running ?? row.enabled),
    hasUi,
    source,
    overridingBuiltin: Boolean(
      !isBrokenBuiltinShell &&
        manifest &&
        BUILTIN_PLUGIN_MAP.has(id) &&
        id !== 'agent-notes' &&
        id !== 'rokbot-schedule' &&
        source !== 'builtin' &&
        row.third_party,
    ),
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

const DANGEROUS_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function validateConfigValues(manifest: PluginManifest | null, candidate: Record<string, unknown>): Record<string, unknown> {
  const schemaMap = new Map((manifest?.configSchema ?? []).map((f) => [f.key, f]));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(candidate)) {
    if (DANGEROUS_CONFIG_KEYS.has(k)) continue;
    const field = schemaMap.get(k);
    if (!field) {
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
