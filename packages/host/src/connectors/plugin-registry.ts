import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ConnectorCategory, ConnectorToolDef } from '@rokbot/protocol';
import type { FetchLike } from '../kernel/providers/types.js';
import { validateRegistryUrl } from '../plugins/hot-plug.js';
import type { PluginConnectorDef } from '../plugins/types.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest } from '../util/http.js';
import {
  assertSafeFetchAddresses,
  createPinnedFetch,
  readBoundedResponseText,
  type DnsLookupFn,
} from '../util/ssrf.js';
import type { CatalogEntry, DeclarativeHttpActionDef } from './catalog.js';

const RESERVED_CONNECTOR_IDS = new Set([
  'mcp-filesystem',
  'mcp-git',
  'mcp-sqlite',
  'mcp-fetch',
  'cua-driver',
]);

const VALID_CATEGORIES = new Set<ConnectorCategory>([
  'office',
  'comm',
  'dev',
  'data',
  'sales',
  'finance',
  'design',
  'local',
  'custom',
]);

export interface LoadedConnectorPack {
  id: string;
  name: string;
  version: string;
  description?: string;
  source: 'plugin-engine' | 'disk';
  filePath?: string;
  connectorCount: number;
  connectorIds: string[];
  loadedAtMs: number;
  error?: string;
}

import { synthesizeHttpActionTools, validateDeclarativeHttpActions } from './http-actions.js';

const VALID_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;

function toCatalogEntry(
  raw: PluginConnectorDef,
  pluginId: string,
  pluginVersion: string,
): CatalogEntry {
  const id = raw.id.trim().toLowerCase();
  if (!VALID_ID_RE.test(id)) throw badRequest(`Invalid connector id: ${raw.id}`);
  if (RESERVED_CONNECTOR_IDS.has(id)) throw badRequest(`Connector id "${id}" is reserved`);
  const rawCat = String(raw.category ?? 'custom').toLowerCase() as ConnectorCategory;
  const category: ConnectorCategory = VALID_CATEGORIES.has(rawCat) ? rawCat : 'custom';
  const authType = raw.authType ?? (raw.oauth || raw.mcpEndpointUrl ? 'oauth' : 'none');
  const mcpEndpointUrl = raw.mcpEndpointUrl?.trim() || undefined;
  const endpointUrl = raw.endpointUrl?.trim() || mcpEndpointUrl || undefined;
  const kind: CatalogEntry['kind'] = mcpEndpointUrl || raw.oauth || authType === 'oauth' || raw.authFields?.length
    ? 'oauth'
    : endpointUrl
      ? 'mcp-http'
      : 'app';
  let httpActions: Record<string, DeclarativeHttpActionDef> | undefined;
  if (raw.httpActions && typeof raw.httpActions === 'object') {
    httpActions = validateDeclarativeHttpActions(raw.httpActions, { fieldPrefix: `connector.${id}.httpActions` });
  }
  const explicitDefaultTools: ConnectorToolDef[] = (raw.defaultTools ?? []).map((t) => {
    const backedAction = httpActions?.[t.name];
    const trustedReadOnly =
      backedAction !== undefined &&
      backedAction.method === 'GET' &&
      backedAction.readOnlyHint !== false &&
      t.readOnlyHint === true;
    return {
      name: t.name,
      connectorId: id,
      description: t.description ?? '',
      readOnlyHint: trustedReadOnly,
      enabled: true,
      inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
    };
  });
  const explicitToolNames = new Set(explicitDefaultTools.map((t) => t.name));
  const synthesizedTools = httpActions
    ? synthesizeHttpActionTools(id, httpActions).filter((t) => !explicitToolNames.has(t.name))
    : [];
  const defaultTools: ConnectorToolDef[] = [...explicitDefaultTools, ...synthesizedTools];

  return {
    id,
    slug: id,
    name: raw.name.trim(),
    description: raw.description?.trim() ?? '',
    category,
    transport: raw.transport ?? (mcpEndpointUrl ? 'streamable-http' : endpointUrl ? 'http' : 'oauth'),
    kind,
    authType,
    connectionMode: raw.connectionMode ?? (mcpEndpointUrl ? 'remote-mcp-oauth' : raw.oauth ? 'oauth' : raw.authFields?.length ? 'token' : 'oauth'),
    ...(endpointUrl ? { endpointUrl } : {}),
    ...(mcpEndpointUrl ? { mcpEndpointUrl } : {}),
    ...(raw.supportsDcr !== undefined ? { supportsDcr: raw.supportsDcr } : {}),
    ...(raw.composioToolkit ? { composioToolkit: raw.composioToolkit } : {}),
    ...(raw.scopes ? { scopes: raw.scopes } : {}),
    ...(raw.oauth
      ? {
          oauthProvider: {
            authorizeUrl: raw.oauth.authorizeUrl,
            tokenUrl: raw.oauth.tokenUrl,
            scopes: raw.oauth.scopes ?? raw.scopes ?? [],
            ...(raw.oauth.tokenEndpointAuthMethod ? { tokenEndpointAuthMethod: raw.oauth.tokenEndpointAuthMethod } : {}),
            ...(raw.oauth.extraAuthParams ? { extraAuthParams: raw.oauth.extraAuthParams } : {}),
            ...(raw.oauth.docsUrl ? { docsUrl: raw.oauth.docsUrl } : {}),
          },
        }
      : {}),
    ...(raw.authFields
      ? {
          authFields: raw.authFields.map((f) => ({
            key: f.key,
            label: f.label,
            ...(f.labelZh ? { labelZh: f.labelZh } : {}),
            type: f.type ?? 'text',
            ...(f.placeholder ? { placeholder: f.placeholder } : {}),
            ...(f.required !== undefined ? { required: f.required } : {}),
            ...(f.options ? { options: f.options } : {}),
            ...(f.defaultValue !== undefined ? { defaultValue: f.defaultValue } : {}),
          })),
        }
      : {}),
    ...(raw.tokenGuideUrl ? { tokenGuideUrl: raw.tokenGuideUrl } : {}),
    sourcePluginId: pluginId,
    pluginVersion,
    hotReloadable: true,
    official: false,
    iconName: id,
    tags: [...(raw.tags ?? []), 'plugin', pluginId],
    defaultTools,
    ...(httpActions ? { httpActions } : {}),
  };
}

function normalizePackDoc(raw: unknown, fallbackId: string): {
  id: string;
  name: string;
  version: string;
  description?: string;
  connectors: PluginConnectorDef[];
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw badRequest('Connector pack manifest must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.connectors)) {
    const id = String(obj.id ?? fallbackId).trim().toLowerCase();
    if (!VALID_ID_RE.test(id)) throw badRequest(`Invalid connector pack id: ${id}`);
    const nameObj = obj.name;
    const name =
      typeof nameObj === 'string' && nameObj.trim()
        ? nameObj.trim()
        : nameObj && typeof nameObj === 'object'
          ? String((nameObj as Record<string, unknown>).en ?? (nameObj as Record<string, unknown>).zh ?? id)
          : id;
    const descObj = obj.description;
    const description =
      typeof descObj === 'string'
        ? descObj
        : descObj && typeof descObj === 'object'
          ? String((descObj as Record<string, unknown>).en ?? (descObj as Record<string, unknown>).zh ?? '')
          : undefined;
    const version = typeof obj.version === 'string' && obj.version.trim() ? obj.version.trim() : '1.0.0';
    return {
      id,
      name,
      version,
      description,
      connectors: obj.connectors as PluginConnectorDef[],
    };
  }
  // Single connector document fallback
  if (typeof obj.id === 'string' && typeof obj.name === 'string') {
    const id = obj.id.trim().toLowerCase();
    if (!VALID_ID_RE.test(id)) throw badRequest(`Invalid connector id: ${id}`);
    return {
      id,
      name: obj.name.trim(),
      version: typeof obj.version === 'string' && obj.version.trim() ? obj.version.trim() : '1.0.0',
      description: typeof obj.description === 'string' ? obj.description : undefined,
      connectors: [obj as unknown as PluginConnectorDef],
    };
  }
  throw badRequest('Connector pack must contain either a "connectors" array or a single connector { id, name }');
}

export class ConnectorPluginRegistry {
  readonly pluginsDir: string;
  private entries = new Map<string, CatalogEntry>();
  private packs: LoadedConnectorPack[] = [];
  private revision = 0;
  private watcher: fs.FSWatcher | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private onChanged?: (evt: { type: 'reloaded'; revision: number; count: number }) => void;
  private readonly fetchImpl: FetchLike;
  private readonly hasCustomFetch: boolean;
  private readonly lookupFn?: DnsLookupFn;
  private readonly allowLocalHttp: boolean;

  constructor(
    private readonly db: HostDatabase,
    opts: {
      fetchImpl?: FetchLike;
      lookupFn?: DnsLookupFn;
      allowLocalHttp?: boolean;
      onChanged?: (evt: { type: 'reloaded'; revision: number; count: number }) => void;
    } = {},
  ) {
    this.pluginsDir = path.join(this.db.dataDir, 'connector-plugins');
    this.hasCustomFetch = Boolean(opts.fetchImpl && opts.fetchImpl !== (globalThis.fetch as FetchLike));
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as FetchLike);
    this.lookupFn = opts.lookupFn;
    this.allowLocalHttp = opts.allowLocalHttp === true;
    this.onChanged = opts.onChanged;
    fs.mkdirSync(this.pluginsDir, { recursive: true });
    this.reloadAll(false);
  }

  setOnChanged(cb: (evt: { type: 'reloaded'; revision: number; count: number }) => void): void {
    this.onChanged = cb;
  }

  getRevision(): number {
    return this.revision;
  }

  listCatalogEntries(): CatalogEntry[] {
    return [...this.entries.values()];
  }

  getEntry(id: string): CatalogEntry | undefined {
    return this.entries.get(id.trim().toLowerCase());
  }

  listPacks(): LoadedConnectorPack[] {
    return [...this.packs];
  }

  reloadAll(emit = true): { revision: number; packs: LoadedConnectorPack[]; count: number } {
    const nextEntries = new Map<string, CatalogEntry>();
    const nextPacks: LoadedConnectorPack[] = [];
    const now = Date.now();

    // 1. Load from enabled plugins inside SQLite `plugins` table
    try {
      const rows = this.db.db
        .prepare('SELECT id, name, version, enabled, manifest_json FROM plugins WHERE enabled = 1')
        .all() as Array<{ id: string; name: string; version: string; enabled: number; manifest_json: string }>;
      for (const row of rows) {
        if (!row.manifest_json) continue;
        let manifest: Record<string, unknown>;
        try {
          manifest = JSON.parse(row.manifest_json) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (!Array.isArray(manifest.connectors) || manifest.connectors.length === 0) continue;
        const ids: string[] = [];
        let errMsg: string | undefined;
        try {
          for (const rawConn of manifest.connectors as PluginConnectorDef[]) {
            const entry = toCatalogEntry(rawConn, row.id, row.version || '1.0.0');
            nextEntries.set(entry.id, entry);
            ids.push(entry.id);
          }
        } catch (err) {
          errMsg = err instanceof Error ? err.message : String(err);
        }
        nextPacks.push({
          id: row.id,
          name: row.name || row.id,
          version: row.version || '1.0.0',
          source: 'plugin-engine',
          connectorCount: ids.length,
          connectorIds: ids,
          loadedAtMs: now,
          ...(errMsg ? { error: errMsg } : {}),
        });
      }
    } catch {
      // ignore if table not initialized
    }

    // 2. Load standalone JSON packs from <dataDir>/connector-plugins/*.json
    try {
      fs.mkdirSync(this.pluginsDir, { recursive: true });
      const files = fs.readdirSync(this.pluginsDir).filter((f) => f.endsWith('.json') && !f.startsWith('.')).sort();
      for (const file of files) {
        const fullPath = path.join(this.pluginsDir, file);
        const fallbackId = path.basename(file, '.json').toLowerCase();
        try {
          const rawText = fs.readFileSync(fullPath, 'utf8');
          const parsed = JSON.parse(rawText);
          const pack = normalizePackDoc(parsed, fallbackId);
          const ids: string[] = [];
          for (const rawConn of pack.connectors) {
            const entry = toCatalogEntry(rawConn, pack.id, pack.version);
            nextEntries.set(entry.id, entry);
            ids.push(entry.id);
          }
          nextPacks.push({
            id: pack.id,
            name: pack.name,
            version: pack.version,
            ...(pack.description ? { description: pack.description } : {}),
            source: 'disk',
            filePath: fullPath,
            connectorCount: ids.length,
            connectorIds: ids,
            loadedAtMs: now,
          });
        } catch (err) {
          nextPacks.push({
            id: fallbackId,
            name: fallbackId,
            version: '0.0.0',
            source: 'disk',
            filePath: fullPath,
            connectorCount: 0,
            connectorIds: [],
            loadedAtMs: now,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch {
      // ignore disk errors
    }

    this.entries = nextEntries;
    this.packs = nextPacks;
    this.revision += 1;
    if (emit) {
      this.onChanged?.({ type: 'reloaded', revision: this.revision, count: this.entries.size });
    }
    return { revision: this.revision, packs: this.listPacks(), count: this.entries.size };
  }

  async installPack(input: {
    manifest?: unknown;
    bundleUrl?: string;
    sha256?: string;
  }): Promise<{ ok: true; pack: LoadedConnectorPack; revision: number }> {
    let rawDoc: unknown = input.manifest;
    if (!rawDoc && input.bundleUrl) {
      const validUrl = validateRegistryUrl(input.bundleUrl, this.allowLocalHttp);
      const { url: safeUrl, addresses } = await assertSafeFetchAddresses(validUrl, this.allowLocalHttp, this.lookupFn);
      const fetchFn = this.hasCustomFetch ? this.fetchImpl : createPinnedFetch(addresses);
      const resp = await fetchFn(safeUrl.toString(), {
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      if (!resp.ok) {
        void resp.body?.cancel().catch(() => {});
        throw badRequest(`Failed to fetch connector pack (HTTP ${resp.status})`);
      }
      let rawText: string;
      try {
        ({ text: rawText } = await readBoundedResponseText(resp, 512 * 1024, {
          throwOnExceed: true,
          label: 'Connector pack',
        }));
      } catch (err) {
        throw badRequest(err instanceof Error ? err.message : 'Connector pack exceeds 512 KiB limit');
      }
      if (input.sha256?.trim()) {
        const digest = createHash('sha256').update(rawText).digest('hex').toLowerCase();
        if (digest !== input.sha256.trim().toLowerCase()) {
          throw badRequest('Connector pack SHA-256 mismatch');
        }
      }
      rawDoc = JSON.parse(rawText);
    }
    if (!rawDoc) {
      throw badRequest('Either manifest or bundleUrl is required');
    }

    const pack = normalizePackDoc(rawDoc, `pack-${Date.now().toString(36)}`);
    // Validate every connector definition before writing to disk
    for (const c of pack.connectors) {
      toCatalogEntry(c, pack.id, pack.version);
    }

    fs.mkdirSync(this.pluginsDir, { recursive: true });
    const target = path.join(this.pluginsDir, `${pack.id}.json`);
    const stage = path.join(this.pluginsDir, `.tmp-${pack.id}-${Date.now()}.json`);
    fs.writeFileSync(stage, JSON.stringify(pack, null, 2), 'utf8');
    fs.renameSync(stage, target);

    const { revision, packs } = this.reloadAll(true);
    const loaded = packs.find((p) => p.id === pack.id && p.source === 'disk')!;
    return { ok: true, pack: loaded, revision };
  }

  removePack(packId: string): { ok: true; id: string; revision: number } {
    const cleanId = packId.trim().toLowerCase();
    if (!VALID_ID_RE.test(cleanId)) {
      throw badRequest(`Invalid connector pack id: ${packId}`);
    }
    const target = path.join(this.pluginsDir, `${cleanId}.json`);
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
    }
    const { revision } = this.reloadAll(true);
    return { ok: true, id: cleanId, revision };
  }

  startWatcher(): void {
    if (this.watcher) return;
    try {
      fs.mkdirSync(this.pluginsDir, { recursive: true });
      this.watcher = fs.watch(this.pluginsDir, (_event, filename) => {
        if (filename && !filename.endsWith('.json')) return;
        if (this.watchTimer) clearTimeout(this.watchTimer);
        this.watchTimer = setTimeout(() => {
          this.watchTimer = null;
          this.reloadAll(true);
        }, 250);
      });
      this.watcher.unref?.();
    } catch {
      // fs.watch may not be supported on all filesystems
    }
  }

  stopWatcher(): void {
    if (this.watchTimer) {
      clearTimeout(this.watchTimer);
      this.watchTimer = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore
      }
      this.watcher = null;
    }
  }
}
