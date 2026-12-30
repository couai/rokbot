import fsSync, { type FSWatcher } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PLUGIN_API_VERSION = 1;
export const SUPPORTED_PLUGIN_API_VERSIONS = new Set([1, 2, 3]);
export const TOOL_NAMESPACE_PREFIX = 'plg_';
export const RESERVED_PLUGIN_IDS = new Set(['__host__', 'system', 'core', 'marketplace']);

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/;
const EVENT_NAME_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;
const NETWORK_SCOPE_SET = new Set(['local', 'loopback', 'lan', 'tailcat']);
const RAW_TOOL_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
const NAMESPACED_TOOL_RE = /^plg_[a-z][a-z0-9_]{1,63}$/;
const PLATFORM_SET = new Set(['darwin', 'win32', 'linux']);
const CATEGORY_SET = new Set(['development', 'automation', 'productivity', 'utilities', 'ai', 'other']);

export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const parse = (raw: string) => {
    const clean = String(raw ?? '').trim().replace(/^v/i, '');
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?/.exec(clean);
    if (!m) return null;
    return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split('.') : [] };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const maxLen = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < maxLen; i += 1) {
    const la = pa.pre[i];
    const lb = pb.pre[i];
    if (la === undefined) return -1;
    if (lb === undefined) return 1;
    const na = /^\d+$/.test(la);
    const nb = /^\d+$/.test(lb);
    if (na && nb) {
      const va = Number(la);
      const vb = Number(lb);
      if (va !== vb) return va > vb ? 1 : -1;
    } else if (la !== lb) {
      return la > lb ? 1 : -1;
    }
  }
  return 0;
}

export interface PluginActionDef {
  id: string;
  label: string | Record<string, string>;
  description?: string;
  tone?: string;
}

export interface PluginManifestV1 {
  id: string;
  apiVersion: 1 | 2 | 3;
  version: string;
  name: string | Record<string, string>;
  description: string | Record<string, string>;
  entry: string;
  category: string;
  tags: string[];
  author: string;
  homepage?: string;
  license?: string;
  icon?: string;
  experimental: boolean;
  platforms: string[];
  slot: string;
  permissions: {
    network: string[];
    filesystem: 'none' | 'workspace' | 'profile' | 'read-daemon';
    shell: boolean;
    botWake?: boolean;
    notifications?: boolean;
    state?: boolean | 'read' | 'write';
    schedules?: boolean | 'read' | 'write';
  };
  events?: string[];
  promptInstructions?: string | Record<string, string>;
  chatCard?: Record<string, unknown>;
  proxy?: Record<string, unknown>;
  ui?: { entry: string; title?: string | Record<string, string> };
  actions?: PluginActionDef[];
  settingsSchema?: unknown;
}

export type PluginManifest = PluginManifestV1;

export interface PluginToolDef {
  name: string;
  namespacedName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnlyHint?: boolean;
  run?: (input: unknown, ctx?: unknown) => Promise<unknown> | unknown;
}

export interface LoadedPluginRecord {
  id: string;
  dir: string;
  manifest: PluginManifestV1;
  tools: PluginToolDef[];
  callTool(name: string, input: unknown): Promise<unknown>;
  runAction(actionId: string, payload?: unknown): Promise<unknown>;
  updateConfig?(nextConfig: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

export function normalizePluginId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const id = raw.trim().toLowerCase();
  if (!PLUGIN_ID_RE.test(id) || RESERVED_PLUGIN_IDS.has(id)) return '';
  return id;
}

export function normalizeRelativeAssetPath(rawPath: unknown): string {
  if (typeof rawPath !== 'string') throw new Error('Invalid plugin file path');
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\\') || trimmed.includes('\0') || trimmed.startsWith('/')) {
    throw new Error(`Invalid relative plugin path: ${String(rawPath)}`);
  }
  const normalized = path.posix.normalize(trimmed).replace(/^\.\//, '');
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Path traversal rejected: ${rawPath}`);
  }
  return normalized;
}

export function namespaceToolName(pluginId: string, rawName: string): string {
  const cleanPlugin = normalizePluginId(pluginId);
  if (!cleanPlugin) throw new Error(`Invalid plugin id: ${pluginId}`);
  const cleanRaw = rawName.trim();
  if (!RAW_TOOL_RE.test(cleanRaw)) {
    throw new Error(`Invalid tool name "${rawName}" for plugin ${cleanPlugin}`);
  }
  const slug = cleanPlugin.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const prefix = `${TOOL_NAMESPACE_PREFIX}${slug}_`;
  const candidate = (cleanRaw.startsWith(prefix) ? cleanRaw : `${prefix}${cleanRaw.toLowerCase()}`).slice(0, 67);
  if (!NAMESPACED_TOOL_RE.test(candidate)) {
    throw new Error(`Namespaced tool name "${candidate}" invalid`);
  }
  return candidate;
}

function normalizeLocalizedText(value: unknown, maxLen: number, fieldName: string, required = false): string | Record<string, string> {
  if (typeof value === 'string') {
    const s = value.trim();
    if (required && !s) throw new Error(`${fieldName} is required`);
    if (s.length > maxLen) throw new Error(`${fieldName} exceeds ${maxLen} chars`);
    return s;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) {
        out[k] = v.trim().slice(0, maxLen);
      }
    }
    if (required && Object.keys(out).length === 0) throw new Error(`${fieldName} is required`);
    return out;
  }
  if (required) throw new Error(`${fieldName} is required`);
  return '';
}

export function validatePluginManifest(raw: unknown): PluginManifestV1 {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Plugin manifest must be a JSON object');
  }
  const r = raw as Record<string, unknown>;
  const id = normalizePluginId(r.id);
  if (!id) throw new Error(`Invalid or reserved plugin id: ${String(r.id)}`);

  const apiVersion = r.apiVersion === undefined ? PLUGIN_API_VERSION : Number(r.apiVersion);
  if (!SUPPORTED_PLUGIN_API_VERSIONS.has(apiVersion)) {
    throw new Error(`Unsupported plugin apiVersion: ${String(r.apiVersion)}`);
  }

  const version = typeof r.version === 'string' ? r.version.trim() : '';
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid semver plugin version: ${String(r.version)}`);
  }

  const name = normalizeLocalizedText(r.name, 120, 'manifest.name', true);
  const description = normalizeLocalizedText(r.description ?? '', 1000, 'manifest.description', false);
  const entry = normalizeRelativeAssetPath(r.entry);
  if (!/\.m?js$/i.test(entry)) {
    throw new Error('manifest.entry must point to an .mjs or .js module');
  }

  const platforms =
    Array.isArray(r.platforms) && r.platforms.length > 0
      ? r.platforms.filter((p): p is string => typeof p === 'string' && PLATFORM_SET.has(p))
      : ['darwin', 'win32', 'linux'];
  if (platforms.length === 0) throw new Error('manifest.platforms contains no supported OS');

  let permissions: PluginManifestV1['permissions'];
  if (Array.isArray(r.permissions)) {
    const scopes = new Set(
      r.permissions
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim()),
    );
    const filesystem: PluginManifestV1['permissions']['filesystem'] = scopes.has('filesystem:read-daemon')
      ? 'read-daemon'
      : scopes.has('filesystem:profile')
        ? 'profile'
        : scopes.has('filesystem:workspace')
          ? 'workspace'
          : 'none';
    permissions = {
      network: [],
      filesystem,
      shell: scopes.has('shell:exec'),
      ...(scopes.has('bot:wake') ? { botWake: true } : {}),
      ...(scopes.has('notifications') ? { notifications: true } : {}),
      ...(scopes.has('state:write') ? { state: 'write' as const } : scopes.has('state:read') ? { state: 'read' as const } : {}),
    };
  } else {
    const rawPerms = (r.permissions && typeof r.permissions === 'object' ? r.permissions : {}) as Record<string, unknown>;
    const network: string[] = [];
    if (Array.isArray(rawPerms.network)) {
      for (const item of rawPerms.network.slice(0, 30)) {
        if (typeof item !== 'string' || !item.trim()) continue;
        const trimmed = item.trim();
        const lower = trimmed.toLowerCase();
        if (NETWORK_SCOPE_SET.has(lower)) {
          if (!network.includes(lower)) network.push(lower);
          continue;
        }
        const u = new URL(trimmed);
        const isLoopbackHttp =
          u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]');
        if (u.protocol !== 'https:' && !isLoopbackHttp) {
          throw new Error('Plugin network permission must use https:, loopback http:, or scope (local/loopback/lan/tailcat)');
        }
        if (!network.includes(u.origin)) network.push(u.origin);
      }
    }
    const fsPerm: PluginManifestV1['permissions']['filesystem'] =
      rawPerms.filesystem === 'workspace' || rawPerms.filesystem === 'profile' || rawPerms.filesystem === 'read-daemon'
        ? rawPerms.filesystem
        : 'none';
    permissions = {
      network,
      filesystem: fsPerm,
      shell: rawPerms.shell === true,
      ...(rawPerms.botWake === true ? { botWake: true } : {}),
      ...(rawPerms.notifications === true ? { notifications: true } : {}),
      ...((rawPerms.state === true || rawPerms.state === 'write' || rawPerms.storage === true || rawPerms.storage === 'write')
        ? { state: 'write' as const }
        : (rawPerms.state === 'read' || rawPerms.storage === 'read')
          ? { state: 'read' as const }
          : {}),
    };
  }

  let events: string[] | undefined;
  if (Array.isArray(r.events)) {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const e of r.events) {
      if (typeof e !== 'string') continue;
      const clean = e.trim();
      if (!EVENT_NAME_RE.test(clean)) continue;
      const low = clean.toLowerCase();
      if (seen.has(low)) continue;
      seen.add(low);
      out.push(clean);
      if (out.length >= 32) break;
    }
    if (out.length > 0) events = out;
  }

  let promptInstructions: string | Record<string, string> | undefined;
  if (r.promptInstructions !== undefined) {
    const normalized = normalizeLocalizedText(r.promptInstructions, 4000, 'manifest.promptInstructions', false);
    if (typeof normalized === 'string' ? normalized.length > 0 : Object.keys(normalized).length > 0) {
      promptInstructions = normalized;
    }
  }

  const chatCard =
    r.chatCard && typeof r.chatCard === 'object' && !Array.isArray(r.chatCard)
      ? (r.chatCard as Record<string, unknown>)
      : undefined;
  const proxy =
    r.proxy && typeof r.proxy === 'object' && !Array.isArray(r.proxy)
      ? (r.proxy as Record<string, unknown>)
      : undefined;

  let ui: PluginManifestV1['ui'];
  if (r.ui && typeof r.ui === 'object' && !Array.isArray(r.ui)) {
    const uiObj = r.ui as Record<string, unknown>;
    ui = {
      entry: normalizeRelativeAssetPath(uiObj.entry),
      ...(uiObj.title !== undefined ? { title: normalizeLocalizedText(uiObj.title, 120, 'manifest.ui.title') } : {}),
    };
  }

  return {
    id,
    apiVersion: apiVersion as 1 | 2,
    version,
    name,
    description,
    entry,
    category: typeof r.category === 'string' && CATEGORY_SET.has(r.category.trim().toLowerCase())
      ? r.category.trim().toLowerCase()
      : 'other',
    tags: Array.isArray(r.tags) ? r.tags.filter((t): t is string => typeof t === 'string').slice(0, 16) : [],
    author: typeof r.author === 'string' ? r.author.trim().slice(0, 120) : 'Community',
    ...(typeof r.homepage === 'string' && /^https:\/\//i.test(r.homepage.trim())
      ? { homepage: r.homepage.trim().slice(0, 512) }
      : {}),
    ...(typeof r.license === 'string' && r.license.trim() ? { license: r.license.trim().slice(0, 64) } : {}),
    ...(typeof r.icon === 'string' && r.icon.trim() ? { icon: r.icon.trim() } : {}),
    experimental: r.experimental === true,
    platforms,
    slot: typeof r.slot === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(r.slot.trim()) ? r.slot.trim() : 'extension',
    permissions,
    ...(events ? { events } : {}),
    ...(promptInstructions !== undefined ? { promptInstructions } : {}),
    ...(chatCard ? { chatCard } : {}),
    ...(proxy ? { proxy } : {}),
    ...(ui ? { ui } : {}),
    ...(Array.isArray(r.actions) ? { actions: r.actions.slice(0, 16) as PluginActionDef[] } : {}),
    ...(r.settingsSchema !== undefined ? { settingsSchema: r.settingsSchema } : {}),
  };
}

const MAX_BUNDLE_FILES = 40;
const MAX_BUNDLE_BYTES = 2 * 1024 * 1024;
const STATE_FILE_NAME = '.state.json';

function guessMimeType(relPath: string): string {
  const ext = path.posix.extname(relPath).toLowerCase();
  switch (ext) {
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8';
    case '.js':
    case '.mjs':
      return 'application/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.woff2':
      return 'font/woff2';
    default:
      return 'application/octet-stream';
  }
}

export interface PluginBundleFileInput {
  path: string;
  content: string;
  encoding?: 'utf8' | 'base64';
}

export interface InstallPluginBundleInput {
  pluginId?: string;
  manifest: unknown;
  files?: PluginBundleFileInput[] | Record<string, string | { content: string; encoding?: 'utf8' | 'base64' }>;
}

/**
 * Discovers, loads and manages RokBot v1 desktop plugins from `<profileDir>/plugins`.
 */
export class PluginHost {
  private readonly pluginsDir: string;
  private readonly statePath: string;
  private readonly loaded = new Map<string, LoadedPluginRecord>();
  private readonly installedManifests = new Map<string, PluginManifestV1>();
  private readonly disabledIds = new Set<string>();
  private readonly watchers = new Map<string, { watcher: FSWatcher; timer: NodeJS.Timeout | null }>();
  private importSeq = 0;
  private stateLoaded = false;

  constructor(pluginsDir: string) {
    this.pluginsDir = pluginsDir;
    this.statePath = path.join(pluginsDir, STATE_FILE_NAME);
  }

  private async loadState(): Promise<void> {
    this.disabledIds.clear();
    try {
      const raw = await fs.readFile(this.statePath, 'utf8');
      const parsed = JSON.parse(raw) as { disabledIds?: unknown };
      if (Array.isArray(parsed?.disabledIds)) {
        for (const id of parsed.disabledIds) {
          const clean = normalizePluginId(id);
          if (clean) this.disabledIds.add(clean);
        }
      }
    } catch {
      // ignore missing/corrupt state file
    }
    this.stateLoaded = true;
  }

  private async saveState(): Promise<void> {
    await fs.mkdir(this.pluginsDir, { recursive: true });
    const payload = JSON.stringify({ disabledIds: Array.from(this.disabledIds).sort() }, null, 2);
    await fs.writeFile(this.statePath, payload, 'utf8');
    this.stateLoaded = true;
  }

  async reload(): Promise<LoadedPluginRecord[]> {
    await this.closeAll();
    this.installedManifests.clear();
    if (!this.stateLoaded) {
      await this.loadState();
    }
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(this.pluginsDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
      throw err;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const dir = path.join(this.pluginsDir, entry.name);
      try {
        const raw = await fs.readFile(path.join(dir, 'rokbot-plugin.json'), 'utf8');
        const manifest = validatePluginManifest(JSON.parse(raw));
        if (manifest.id !== entry.name) continue;
        if (!manifest.platforms.includes(process.platform)) continue;

        this.installedManifests.set(manifest.id, manifest);
        if (this.disabledIds.has(manifest.id)) {
          continue;
        }

        const realDir = await fs.realpath(dir);
        const realEntry = await fs.realpath(path.join(dir, manifest.entry));
        const rel = path.relative(realDir, realEntry);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
          continue;
        }

        this.importSeq += 1;
        const mod = (await import(`${pathToFileURL(realEntry).href}?t=${Date.now()}-${this.importSeq}`)) as Record<string, unknown>;
        const exported = mod.default ?? mod.plugin ?? mod.createPlugin;
        const ctx = { pluginId: manifest.id, dir: realDir, manifest };
        const instance = (typeof exported === 'function' ? await (exported as (c: unknown) => Promise<unknown>)(ctx) : exported) as Record<
          string,
          unknown
        >;
        if (!instance || typeof instance !== 'object') continue;

        if (typeof instance.setup === 'function') {
          await (instance.setup as (c: unknown) => Promise<unknown>)(ctx);
        }
        if (typeof instance.start === 'function') {
          await (instance.start as (c: unknown) => Promise<unknown>)(ctx);
        }

        const rawTools = Array.isArray(instance.tools) ? instance.tools : [];
        const tools: PluginToolDef[] = [];
        const toolMap = new Map<string, PluginToolDef>();
        for (const t of rawTools) {
          if (!t || typeof t !== 'object') continue;
          const toolObj = t as Record<string, unknown>;
          const rawName = typeof toolObj.name === 'string' ? toolObj.name.trim() : '';
          if (!rawName) continue;
          const namespacedName = namespaceToolName(manifest.id, rawName);
          const def: PluginToolDef = {
            name: rawName,
            namespacedName,
            description: typeof toolObj.description === 'string' ? toolObj.description : '',
            inputSchema:
              toolObj.inputSchema && typeof toolObj.inputSchema === 'object'
                ? (toolObj.inputSchema as Record<string, unknown>)
                : { type: 'object', properties: {} },
            ...(typeof toolObj.readOnlyHint === 'boolean' ? { readOnlyHint: toolObj.readOnlyHint } : {}),
            run: typeof toolObj.run === 'function' ? (toolObj.run as PluginToolDef['run']) : undefined,
          };
          tools.push(def);
          toolMap.set(rawName, def);
          toolMap.set(namespacedName, def);
        }

        const record: LoadedPluginRecord = {
          id: manifest.id,
          dir: realDir,
          manifest,
          tools,
          async callTool(name: string, input: unknown): Promise<unknown> {
            const found = toolMap.get(name);
            if (found?.run) {
              return found.run(input, ctx);
            }
            if (typeof instance.callTool === 'function') {
              return (instance.callTool as (n: string, i: unknown, c: unknown) => Promise<unknown>)(name, input, ctx);
            }
            throw new Error(`Tool "${name}" not found in plugin ${manifest.id}`);
          },
          async runAction(actionId: string, payload?: unknown): Promise<unknown> {
            if (typeof instance.runAction !== 'function') {
              throw new Error(`Plugin ${manifest.id} does not implement runAction`);
            }
            return (instance.runAction as (a: string, p: unknown, c: unknown) => Promise<unknown>)(actionId, payload, ctx);
          },
          ...(typeof instance.updateConfig === 'function'
            ? {
                async updateConfig(nextConfig: Record<string, unknown>): Promise<unknown> {
                  return (instance.updateConfig as (c: Record<string, unknown>) => Promise<unknown>)(nextConfig);
                },
              }
            : {}),
          async close(): Promise<void> {
            if (typeof instance.stop === 'function') {
              await (instance.stop as () => Promise<void> | void)();
            }
            if (typeof instance.close === 'function') {
              await (instance.close as () => Promise<void> | void)();
            }
          },
        };

        this.loaded.set(manifest.id, record);
      } catch {
        // Ignore malformed plugins so one broken extension never breaks desktop boot.
      }
    }

    return Array.from(this.loaded.values());
  }

  listInstalled(): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const [id, manifest] of this.installedManifests.entries()) {
      const enabled = !this.disabledIds.has(id);
      const rec = this.loaded.get(id);
      out.push({
        id,
        version: manifest.version,
        name: manifest.name,
        description: manifest.description,
        category: manifest.category,
        author: manifest.author,
        icon: manifest.icon,
        slot: manifest.slot,
        enabled,
        available: true,
        running: Boolean(rec),
        hasUi: Boolean(manifest.ui?.entry),
        ...(manifest.ui ? { ui: manifest.ui } : {}),
        status: {
          ready: enabled && Boolean(rec),
          enabled,
          toolCount: rec?.tools.length ?? 0,
        },
        tools:
          rec?.tools.map((t) => ({
            name: t.name,
            namespacedName: t.namespacedName,
            description: t.description,
            inputSchema: t.inputSchema,
          })) ?? [],
        actions: manifest.actions ?? [],
      });
    }
    return out;
  }

  async installBundle(input: InstallPluginBundleInput): Promise<{ ok: true; id: string; plugin: Record<string, unknown> }> {
    const manifest = validatePluginManifest(input?.manifest);
    if (input.pluginId && normalizePluginId(input.pluginId) !== manifest.id) {
      throw new Error(`Bundle pluginId mismatch: ${input.pluginId} !== ${manifest.id}`);
    }

    const normalizedFiles: Array<{ relPath: string; buf: Buffer }> = [];
    let totalBytes = 0;

    const pushFile = (rawPath: string, content: string, encoding: 'utf8' | 'base64' = 'utf8') => {
      if (normalizedFiles.length >= MAX_BUNDLE_FILES) {
        throw new Error(`Plugin bundle exceeds max file count (${MAX_BUNDLE_FILES})`);
      }
      const relPath = normalizeRelativeAssetPath(rawPath);
      const buf = Buffer.from(content, encoding === 'base64' ? 'base64' : 'utf8');
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_BUNDLE_BYTES) {
        throw new Error(`Plugin bundle exceeds max size (${MAX_BUNDLE_BYTES} bytes)`);
      }
      normalizedFiles.push({ relPath, buf });
    };

    const rawFiles = input.files;
    if (Array.isArray(rawFiles)) {
      for (const f of rawFiles) {
        if (!f || typeof f !== 'object') throw new Error('Invalid bundle file entry');
        pushFile(f.path, String(f.content ?? ''), f.encoding === 'base64' ? 'base64' : 'utf8');
      }
    } else if (rawFiles && typeof rawFiles === 'object') {
      for (const [p, v] of Object.entries(rawFiles)) {
        if (typeof v === 'string') {
          pushFile(p, v, 'utf8');
        } else if (v && typeof v === 'object') {
          pushFile(p, String(v.content ?? ''), v.encoding === 'base64' ? 'base64' : 'utf8');
        } else {
          throw new Error(`Invalid bundle content for ${p}`);
        }
      }
    }

    const manifestJson = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
    const existingIdx = normalizedFiles.findIndex((f) => f.relPath === 'rokbot-plugin.json');
    if (existingIdx >= 0) {
      normalizedFiles[existingIdx] = { relPath: 'rokbot-plugin.json', buf: manifestJson };
    } else {
      totalBytes += manifestJson.byteLength;
      if (totalBytes > MAX_BUNDLE_BYTES) {
        throw new Error(`Plugin bundle exceeds max size (${MAX_BUNDLE_BYTES} bytes)`);
      }
      normalizedFiles.push({ relPath: 'rokbot-plugin.json', buf: manifestJson });
    }

    if (!normalizedFiles.some((f) => f.relPath === manifest.entry)) {
      throw new Error(`Plugin bundle is missing entry file: ${manifest.entry}`);
    }

    await fs.mkdir(this.pluginsDir, { recursive: true });
    const targetDir = path.join(this.pluginsDir, manifest.id);
    const stagingDir = path.join(this.pluginsDir, `.tmp-${manifest.id}-${Date.now()}`);
    await fs.mkdir(stagingDir, { recursive: true });
    try {
      for (const f of normalizedFiles) {
        const dest = path.join(stagingDir, f.relPath);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.writeFile(dest, f.buf);
      }
      await fs.rm(targetDir, { recursive: true, force: true });
      await fs.rename(stagingDir, targetDir);
    } catch (err) {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }

    if (!this.stateLoaded) await this.loadState();
    this.disabledIds.delete(manifest.id);
    await this.saveState();
    await this.reload();

    const plugin = this.listInstalled().find((p) => p.id === manifest.id) ?? {
      id: manifest.id,
      version: manifest.version,
      name: manifest.name,
      enabled: true,
    };
    return { ok: true, id: manifest.id, plugin };
  }

  async reloadPlugin(_pluginId?: string): Promise<LoadedPluginRecord[]> {
    return this.reload();
  }

  unwatchPluginDir(pluginId: string): boolean {
    const entry = this.watchers.get(pluginId);
    if (!entry) return false;
    this.watchers.delete(pluginId);
    if (entry.timer) clearTimeout(entry.timer);
    try {
      entry.watcher.close();
    } catch {
      // ignore
    }
    return true;
  }

  async watchPluginDir(sourceDir: string, pluginIdHint?: string): Promise<{ ok: true; pluginId: string; sourceDir: string }> {
    const resolvedDir = await fs.realpath(sourceDir);
    let pluginId = pluginIdHint?.trim() ?? '';
    if (!pluginId) {
      const raw = JSON.parse(await fs.readFile(path.join(resolvedDir, 'rokbot-plugin.json'), 'utf8')) as { id?: string };
      pluginId = normalizePluginId(raw?.id);
    }
    if (!pluginId) throw new Error('Unable to determine plugin id for watch directory');
    this.unwatchPluginDir(pluginId);

    const state: { watcher: FSWatcher | null; timer: NodeJS.Timeout | null } = { watcher: null, timer: null };
    const onChange = (_eventType: string, filename: string | Buffer | null) => {
      const name = String(filename ?? '');
      if (name === '.install-meta.json' || name.startsWith('.git') || name.includes('node_modules')) return;
      if (state.timer) clearTimeout(state.timer);
      state.timer = setTimeout(() => {
        state.timer = null;
        if (!this.watchers.has(pluginId)) return;
        void this.reloadPlugin(pluginId).catch(() => {});
      }, 300);
      state.timer.unref?.();
    };
    let watcher: FSWatcher;
    try {
      watcher = fsSync.watch(resolvedDir, { recursive: true }, onChange);
    } catch {
      watcher = fsSync.watch(resolvedDir, onChange);
    }
    watcher.unref?.();
    watcher.on?.('error', () => {});
    state.watcher = watcher;
    this.watchers.set(pluginId, state as { watcher: FSWatcher; timer: NodeJS.Timeout | null });
    return { ok: true, pluginId, sourceDir: resolvedDir };
  }

  async uninstallPlugin(rawPluginId: string): Promise<{ ok: true; id: string }> {
    const id = normalizePluginId(rawPluginId);
    if (!id) throw new Error(`Invalid plugin id: ${rawPluginId}`);
    this.unwatchPluginDir(id);
    if (!this.stateLoaded) await this.loadState();
    this.disabledIds.delete(id);
    await this.saveState();
    await fs.rm(path.join(this.pluginsDir, id), { recursive: true, force: true });
    await this.reload();
    return { ok: true, id };
  }

  async togglePlugin(rawPluginId: string, enabled: boolean): Promise<{ ok: true; id: string; enabled: boolean }> {
    const id = normalizePluginId(rawPluginId);
    if (!id) throw new Error(`Invalid plugin id: ${rawPluginId}`);
    if (!this.stateLoaded) await this.loadState();
    if (!this.installedManifests.has(id)) {
      const exists = await fs
        .stat(path.join(this.pluginsDir, id, 'rokbot-plugin.json'))
        .then(() => true)
        .catch(() => false);
      if (!exists) throw new Error(`Plugin not installed: ${id}`);
    }
    if (enabled) {
      this.disabledIds.delete(id);
    } else {
      this.disabledIds.add(id);
    }
    await this.saveState();
    await this.reload();
    return { ok: true, id, enabled };
  }

  async readUiAsset(
    rawPluginId: string,
    rawRelPath?: string,
  ): Promise<{ ok: true; contentType: string; dataBase64: string; size: number }> {
    const id = normalizePluginId(rawPluginId);
    if (!id) throw new Error(`Invalid plugin id: ${rawPluginId}`);
    const manifest = this.installedManifests.get(id);
    const defaultEntry = manifest?.ui?.entry || 'ui/index.html';
    const relPath = normalizeRelativeAssetPath(rawRelPath && rawRelPath.trim() ? rawRelPath : defaultEntry);
    const pluginDir = path.join(this.pluginsDir, id);
    const realDir = await fs.realpath(pluginDir);
    const realFile = await fs.realpath(path.join(realDir, relPath));
    const rel = path.relative(realDir, realFile);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`UI asset escapes plugin directory: ${relPath}`);
    }
    const buf = await fs.readFile(realFile);
    return {
      ok: true,
      contentType: guessMimeType(relPath),
      dataBase64: buf.toString('base64'),
      size: buf.byteLength,
    };
  }

  listPublic(): Array<{
    id: string;
    version: string;
    name: string | Record<string, string>;
    description: string | Record<string, string>;
    slot: string;
    tools: Array<{ name: string; namespacedName: string; description: string; inputSchema: Record<string, unknown>; readOnlyHint?: boolean }>;
    actions: PluginActionDef[];
  }> {
    return Array.from(this.loaded.values()).map((p) => ({
      id: p.id,
      version: p.manifest.version,
      name: p.manifest.name,
      description: p.manifest.description,
      slot: p.manifest.slot,
      tools: p.tools.map((t) => ({
        name: t.name,
        namespacedName: t.namespacedName,
        description: t.description,
        inputSchema: t.inputSchema,
        ...(t.readOnlyHint === true ? { readOnlyHint: true } : {}),
      })),
      actions: p.manifest.actions ?? [],
    }));
  }

  async callTool(pluginId: string, tool: string, input: unknown): Promise<unknown> {
    const rec = this.loaded.get(pluginId);
    if (!rec) throw new Error(`Plugin not loaded: ${pluginId}`);
    return rec.callTool(tool, input);
  }

  async runAction(pluginId: string, actionId: string, payload?: unknown): Promise<unknown> {
    const rec = this.loaded.get(pluginId);
    if (!rec) throw new Error(`Plugin not loaded: ${pluginId}`);
    return rec.runAction(actionId, payload);
  }

  async closeAll(): Promise<void> {
    for (const id of Array.from(this.watchers.keys())) {
      this.unwatchPluginDir(id);
    }
    for (const rec of this.loaded.values()) {
      await rec.close().catch(() => {});
    }
    this.loaded.clear();
  }
}
