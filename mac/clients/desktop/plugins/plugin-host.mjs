import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PLUGIN_HOST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SDK_LOADER_CANDIDATES = [
  path.resolve(PLUGIN_HOST_DIR, '../../plugins/sdk/loader.mjs'),
  path.resolve(PLUGIN_HOST_DIR, '../../../../plugins/sdk/loader.mjs'),
  path.resolve(PLUGIN_HOST_DIR, '../../../plugins/sdk/loader.mjs'),
];
let sdkLoaderPromise = null;
async function getSdkLoader() {
  if (!sdkLoaderPromise) {
    const hit = SDK_LOADER_CANDIDATES.find(p => existsSync(p));
    if (!hit) return null;
    const pending = import(pathToFileURL(hit).href).catch(error => {
      if (sdkLoaderPromise === pending) {
        sdkLoaderPromise = null;
      }
      throw error;
    });
    sdkLoaderPromise = pending;
  }
  return sdkLoaderPromise;
}

const VALID_COMPUTER_BACKENDS = new Set(['auto', 'cua', 'native', 'both']);

/**
 * Normalize a computer GUI backend mode to `'auto' | 'cua' | 'native' | 'both'`.
 */
export function normalizeComputerBackend(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return VALID_COMPUTER_BACKENDS.has(value) ? value : 'auto';
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson(value, fallback = null) {
  if (value === undefined) return fallback;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return fallback;
  }
}

function readPluginTools(plugin) {
  const tools = typeof plugin?.getTools === 'function' ? plugin.getTools() : plugin?.tools;
  return Array.isArray(tools) ? tools : [];
}

function isPlatformSupported(plugin, platform) {
  if (!Array.isArray(plugin?.platforms) || plugin.platforms.length === 0) return true;
  return plugin.platforms.includes(platform);
}

function pickLabel(value, fallback = '') {
  if (typeof value === 'string') return value;
  if (isPlainObject(value)) return value.en ?? value.zh ?? fallback;
  return fallback;
}

const ICON_PRESET_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const ICON_DATA_URL_RE = /^data:image\/(?:png|jpe?g|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/i;

function sanitizePluginIcon(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (ICON_PRESET_RE.test(trimmed)) return trimmed.toLowerCase();
  if (trimmed.length <= 262144 && ICON_DATA_URL_RE.test(trimmed)) return trimmed;
  if (trimmed.length <= 2048) {
    try {
      const u = new URL(trimmed);
      if (u.protocol === 'https:' && !u.username && !u.password) return u.toString();
    } catch {}
  }
  return null;
}

function sanitizePluginIconDataUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 262144) return null;
  return ICON_DATA_URL_RE.test(trimmed) ? trimmed : null;
}

function sanitizeAction(action) {
  if (!isPlainObject(action) || typeof action.id !== 'string' || !action.id) return null;
  const label = pickLabel(action.label, action.id) || action.id;
  return cloneJson({
    id: action.id,
    label,
    ...(typeof action.description === 'string' ? { description: action.description } : {}),
    ...(Array.isArray(action.platforms) ? { platforms: action.platforms } : {}),
    ...(typeof action.tone === 'string' ? { tone: action.tone } : {}),
  });
}

function emptyStore() {
  return { version: 1, enabled: {}, config: {} };
}

function sanitizeStore(raw) {
  if (!isPlainObject(raw)) return emptyStore();
  const enabled = {};
  if (isPlainObject(raw.enabled)) {
    for (const [key, value] of Object.entries(raw.enabled)) {
      if (typeof value === 'boolean') enabled[key] = value;
    }
  }
  const config = {};
  if (isPlainObject(raw.config)) {
    for (const [key, value] of Object.entries(raw.config)) {
      if (isPlainObject(value)) config[key] = cloneJson(value, {});
    }
  }
  const extra = {};
  if (typeof raw.computerBackendMode === 'string') {
    extra.computerBackendMode = normalizeComputerBackend(raw.computerBackendMode);
  }
  return { version: 1, ...extra, enabled, config };
}

/**
 * Manage desktop capability plugins, slot resolution, config persistence, and tool routing.
 */
export function createPluginHost({
  profile,
  config,
  root,
  isEnabled = () => true,
  decideLocalUse,
  platform = process.platform,
  env = process.env,
  backend,
  computerBackend,
  plugins = [],
  onStatusChanged = () => {},
  onPluginEvent = () => {},
  onCatalogChanged = () => {},
} = {}) {
  const storePath = profile ? path.join(profile, 'local-exec', 'plugins.json') : null;
  let store = emptyStore();
  let storeLoadPromise = null;
  let writeTail = Promise.resolve();
  let reloadTail = Promise.resolve();
  let closed = false;

  const builtinRecords = (Array.isArray(plugins) ? plugins : []).map(entry => ({
    factory: typeof entry === 'function' ? entry : null,
    instance: typeof entry === 'function' ? null : entry,
    active: false,
    started: false,
    tools: [],
    thirdParty: false,
  }));
  let externalRecords = [];
  let records = [...builtinRecords];

  let currentTools = [];
  let ownerByTool = new Map();
  let lastCatalogSignature = '';
  const eventListeners = new Set();

  async function ensureStoreLoaded() {
    if (storeLoadPromise) return storeLoadPromise;
    storeLoadPromise = (async () => {
      if (!storePath) return;
      try {
        const raw = await readFile(storePath, 'utf8');
        store = sanitizeStore(JSON.parse(raw));
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          store = emptyStore();
        }
      }
    })();
    return storeLoadPromise;
  }

  function persistStore() {
    if (!storePath) return Promise.resolve();
    const snapshot = JSON.stringify(store, null, 2);
    const next = writeTail.catch(() => {}).then(async () => {
      await mkdir(path.dirname(storePath), { recursive: true, mode: 0o700 });
      const tmpPath = `${storePath}.${randomUUID()}.tmp`;
      await writeFile(tmpPath, snapshot, { mode: 0o600 });
      await rename(tmpPath, storePath);
    });
    writeTail = next;
    return next;
  }

  function resolveComputerBackendMode() {
    const raw = (typeof env?.ROKBOT_COMPUTER_BACKEND === 'string' && env.ROKBOT_COMPUTER_BACKEND.trim())
      || store.computerBackendMode
      || store.config?.['computer-gui']?.computerBackendMode
      || store.config?.['computer-gui']?.backend
      || store.config?.['cua-driver']?.computerBackendMode
      || store.config?.['cua-driver']?.backend
      || store.config?.['native-computer']?.computerBackendMode
      || store.config?.['native-computer']?.backend
      || config?.computerBackendMode
      || config?.computerBackend
      || computerBackend
      || backend;
    return normalizeComputerBackend(raw);
  }

  function isPluginEnabled(plugin) {
    if (!plugin?.id) return false;
    if (typeof store.enabled[plugin.id] === 'boolean') {
      return store.enabled[plugin.id];
    }
    return plugin.defaultEnabled !== false;
  }

  function emitPluginEvent(pluginId, eventOrPayload, data) {
    if (closed) return;
    const evt = isPlainObject(eventOrPayload)
      ? {
          pluginId,
          ...cloneJson(eventOrPayload, {}),
          timestamp: eventOrPayload.timestamp ?? new Date().toISOString(),
        }
      : {
          pluginId,
          event: String(eventOrPayload ?? 'event'),
          ...(data !== undefined ? { data: cloneJson(data) } : {}),
          timestamp: new Date().toISOString(),
        };

    try {
      onPluginEvent(evt);
    } catch {}
    for (const listener of eventListeners) {
      try {
        listener(evt);
      } catch {}
    }
    if (evt.event === 'status.changed') {
      try {
        onStatusChanged(getSnapshot());
      } catch {}
    }
  }

  function makeContext(pluginIdOrGetter) {
    const resolveId = () => (typeof pluginIdOrGetter === 'function' ? pluginIdOrGetter() : pluginIdOrGetter);
    return {
      get pluginId() {
        return resolveId();
      },
      profile,
      config,
      root,
      platform,
      env,
      decideLocalUse,
      get pluginConfig() {
        const id = resolveId();
        return cloneJson(store.config[id] ?? {}, {});
      },
      enabled: () => {
        if (closed || !isEnabled()) return false;
        const record = findRecord(resolveId());
        if (!record?.instance) return false;
        return isPluginEnabled(record.instance);
      },
      emitEvent: (eventOrPayload, data) => emitPluginEvent(resolveId(), eventOrPayload, data),
      reloadHost: () => reload(),
      updateConfig: patch => updatePluginConfig(resolveId(), patch),
    };
  }

  function findRecord(id) {
    if (typeof id !== 'string' || !id) return undefined;
    return records.find(record => (record.instance?.id ?? record.factory?.id) === id);
  }

  async function resolveRecordInstance(record) {
    if (record.instance) return record.instance;
    if (!record.factory) return null;
    let resolvedId = record.factory.id ?? '';
    const instance = await record.factory(makeContext(() => resolvedId));
    if (instance?.id) resolvedId = instance.id;
    record.instance = instance ?? null;
    if (record.instance && typeof record.instance.start !== 'function') {
      record.started = true;
    }
    return record.instance;
  }

  async function startRecord(record) {
    const instance = await resolveRecordInstance(record);
    if (!instance) return [];
    if (typeof instance.start === 'function') {
      await instance.start(makeContext(instance.id));
      record.started = true;
    } else if (!record.started && record.factory) {
      const fresh = await record.factory(makeContext(instance.id));
      record.instance = fresh ?? instance;
      record.started = true;
    }
    record.tools = readPluginTools(record.instance);
    return record.tools;
  }

  async function deactivateRecord(record, { closeInstance = true } = {}) {
    record.active = false;
    record.tools = [];
    if (!record.instance) return;
    if (record.started || closeInstance) {
      try {
        await record.instance.stop?.();
      } catch {}
      if (closeInstance) {
        try {
          await record.instance.close?.();
        } catch {}
        record.started = false;
      }
    }
  }

  function formatPluginSnapshot(record) {
    const plugin = record.instance;
    if (!plugin?.id) return null;
    const supported = isPlatformSupported(plugin, platform);
    const enabled = isPluginEnabled(plugin);
    const rawStatus = typeof plugin.getStatus === 'function' ? plugin.getStatus() : undefined;
    const status = cloneJson(
      isPlainObject(rawStatus)
        ? rawStatus
        : {
            available: record.active && record.tools.length > 0,
            toolCount: record.tools.length,
            enabled: Boolean(isEnabled()) && enabled,
          },
      {},
    );
    const available = supported && enabled && Boolean(
      isPlainObject(rawStatus) && typeof rawStatus.available === 'boolean'
        ? rawStatus.available
        : (record.active && record.tools.length > 0),
    );
    const actions = Array.isArray(plugin.actions)
      ? plugin.actions.map(sanitizeAction).filter(Boolean)
      : [];

    const ui = isPlainObject(plugin.ui)
      ? cloneJson({
          ...plugin.ui,
          ...(plugin.ui.title !== undefined ? { title: pickLabel(plugin.ui.title, plugin.id) } : {}),
        })
      : undefined;

    const icon = sanitizePluginIcon(plugin.icon);
    const iconDataUrl = sanitizePluginIconDataUrl(plugin.iconDataUrl);
    const category = typeof plugin.category === 'string' && plugin.category.trim()
      ? plugin.category.trim().slice(0, 32)
      : undefined;
    const tags = Array.isArray(plugin.tags)
      ? plugin.tags.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim().slice(0, 32)).slice(0, 16)
      : undefined;
    const version = typeof plugin.version === 'string' && plugin.version.trim()
      ? plugin.version.trim().slice(0, 32)
      : undefined;
    const author = typeof plugin.author === 'string' && plugin.author.trim()
      ? plugin.author.trim().slice(0, 120)
      : undefined;
    const homepage = typeof plugin.homepage === 'string' && /^https:\/\//i.test(plugin.homepage.trim())
      ? plugin.homepage.trim().slice(0, 512)
      : undefined;
    const experimental = typeof plugin.experimental === 'boolean' ? plugin.experimental : undefined;
    const thirdParty = Boolean(record.thirdParty || plugin.thirdParty);
    const removable = Boolean(record.removable || plugin.removable || thirdParty);

    return {
      id: plugin.id,
      name: pickLabel(plugin.name, plugin.id) || plugin.id,
      description: pickLabel(plugin.description, ''),
      slot: plugin.slot ?? 'general',
      enabled,
      available,
      status,
      ...(icon ? { icon } : {}),
      ...(iconDataUrl ? { iconDataUrl } : {}),
      ...(category ? { category } : {}),
      ...(tags && tags.length > 0 ? { tags } : {}),
      ...(version ? { version } : {}),
      ...(author ? { author } : {}),
      ...(homepage ? { homepage } : {}),
      ...(experimental !== undefined ? { experimental } : {}),
      ...(thirdParty ? { thirdParty: true } : {}),
      ...(removable ? { removable: true } : {}),
      ...(ui ? { ui } : {}),
      ...(actions.length > 0 ? { actions } : {}),
      ...(plugin.settingsSchema !== undefined && plugin.settingsSchema !== null ? { settingsSchema: cloneJson(plugin.settingsSchema) } : {}),
      config: cloneJson(store.config[plugin.id] ?? {}, {}),
    };
  }

  function getPlugins() {
    return records.map(formatPluginSnapshot).filter(Boolean);
  }

  function computeActiveBackend() {
    const activeGuiIds = new Set(
      records
        .filter(record => record.active && record.instance?.slot === 'computer-gui' && record.tools.length > 0)
        .map(record => record.instance.id),
    );
    const hasCua = activeGuiIds.has('cua-driver');
    const hasNative = activeGuiIds.has('native-computer');
    if (hasCua && hasNative) return 'both';
    if (hasCua) return 'cua';
    if (hasNative) return 'native';
    if (activeGuiIds.size > 0) return [...activeGuiIds][0];
    return 'none';
  }

  function getSnapshot() {
    return {
      platform,
      enabled: Boolean(isEnabled()),
      computerBackendMode: resolveComputerBackendMode(),
      activeBackend: computeActiveBackend(),
      tools: [...currentTools],
      plugins: getPlugins(),
    };
  }

  async function syncExternalRecords() {
    if (!profile) return;
    const loader = await getSdkLoader();
    if (!loader) return;
    const discovered = await loader.discoverInstalledPlugins({ profile }).catch(() => []);
    const builtinIds = new Set(
      builtinRecords.map(r => r.instance?.id ?? r.factory?.id).filter(Boolean),
    );
    const nextExternal = [];
    for (const item of discovered) {
      if (builtinIds.has(item.id)) continue;
      const existing = externalRecords.find(r => (r.instance?.id ?? r.factory?.id) === item.id);
      if (existing && existing.manifestVersion === item.manifest.version && existing.installedAt === item.meta?.installedAt) {
        nextExternal.push(existing);
        continue;
      }
      if (existing) {
        await deactivateRecord(existing, { closeInstance: true });
      }
      try {
        const loaded = await loader.loadExternalPluginRecord(item);
        nextExternal.push({
          factory: loaded.factory,
          instance: null,
          active: false,
          started: false,
          tools: [],
          thirdParty: true,
          removable: true,
          manifestVersion: item.manifest.version,
          installedAt: item.meta?.installedAt ?? null,
        });
      } catch (err) {
        console.warn(`[plugin-host] failed to load third-party plugin ${item.id}:`, err?.message || err);
      }
    }
    for (const old of externalRecords) {
      const oldId = old.instance?.id ?? old.factory?.id;
      if (!nextExternal.some(n => (n.instance?.id ?? n.factory?.id) === oldId)) {
        await deactivateRecord(old, { closeInstance: true });
      }
    }
    externalRecords = nextExternal;
    records = [...builtinRecords, ...externalRecords];
  }

  async function runReload() {
    await ensureStoreLoaded();
    await syncExternalRecords();
    if (closed) return getSnapshot();

    for (const record of records) {
      await resolveRecordInstance(record);
    }
    if (closed) return getSnapshot();

    const computerBackendMode = resolveComputerBackendMode();
    const guiCandidates = [];
    const otherCandidates = [];
    const ineligible = [];

    for (const record of records) {
      const plugin = record.instance;
      if (!plugin?.id) continue;
      if (!isPlatformSupported(plugin, platform) || !isPluginEnabled(plugin)) {
        ineligible.push(record);
      } else if (plugin.slot === 'computer-gui') {
        guiCandidates.push(record);
      } else {
        otherCandidates.push(record);
      }
    }

    for (const record of ineligible) {
      await deactivateRecord(record, { closeInstance: true });
    }

    guiCandidates.sort((a, b) => (b.instance?.priority ?? 0) - (a.instance?.priority ?? 0));
    otherCandidates.sort((a, b) => (b.instance?.priority ?? 0) - (a.instance?.priority ?? 0));

    let autoSelectedWinner = null;
    for (const record of guiCandidates) {
      const id = record.instance.id;
      if (computerBackendMode === 'cua' && id !== 'cua-driver') {
        await deactivateRecord(record, { closeInstance: true });
        continue;
      }
      if (computerBackendMode === 'native' && id !== 'native-computer') {
        await deactivateRecord(record, { closeInstance: true });
        continue;
      }
      if (computerBackendMode === 'auto' && autoSelectedWinner) {
        await deactivateRecord(record, { closeInstance: true });
        continue;
      }

      const tools = await startRecord(record);
      if (closed) {
        await deactivateRecord(record, { closeInstance: true });
        continue;
      }

      if (tools.length > 0) {
        record.active = true;
        if (computerBackendMode === 'auto') {
          autoSelectedWinner = record;
        }
      } else {
        await deactivateRecord(record, { closeInstance: true });
      }
    }

    for (const record of otherCandidates) {
      await startRecord(record);
      if (closed) {
        await deactivateRecord(record, { closeInstance: true });
        continue;
      }
      record.active = true;
    }

    if (closed) return getSnapshot();

    const nextTools = [];
    const nextOwners = new Map();
    const activeOrdered = records
      .filter(record => record.active && record.instance)
      .sort((a, b) => (b.instance?.priority ?? 0) - (a.instance?.priority ?? 0));

    for (const record of activeOrdered) {
      for (const tool of record.tools) {
        if (!tool?.name || nextOwners.has(tool.name)) continue;
        nextOwners.set(tool.name, record.instance);
        nextTools.push(tool);
      }
    }

    currentTools = nextTools;
    ownerByTool = nextOwners;

    const catalogSignature = JSON.stringify({
      tools: currentTools.map(tool => tool.name),
      active: activeOrdered.map(record => record.instance.id),
    });
    if (catalogSignature !== lastCatalogSignature) {
      lastCatalogSignature = catalogSignature;
      try {
        onCatalogChanged([...currentTools]);
      } catch {}
    }

    const snapshot = getSnapshot();
    try {
      onStatusChanged(snapshot);
    } catch {}
    return snapshot;
  }

  function reload() {
    const next = reloadTail.catch(() => {}).then(runReload);
    reloadTail = next;
    return next;
  }

  async function setPluginEnabled(id, enabled) {
    await ensureStoreLoaded();
    for (const record of records) {
      await resolveRecordInstance(record);
    }
    const record = findRecord(id);
    if (!record?.instance) {
      throw new Error(`Unknown plugin: ${id}`);
    }
    store.enabled[id] = Boolean(enabled);
    await persistStore();
    return reload();
  }

  async function updatePluginConfig(id, patch) {
    await ensureStoreLoaded();
    for (const record of records) {
      await resolveRecordInstance(record);
    }
    const record = findRecord(id);
    if (!record?.instance) {
      throw new Error(`Unknown plugin: ${id}`);
    }
    if (!isPlainObject(patch)) {
      throw new Error('Plugin config patch must be a plain object');
    }
    const nextConfig = {
      ...(store.config[id] ?? {}),
      ...cloneJson(patch, {}),
    };
    store.config[id] = nextConfig;
    await persistStore();

    let updateResult;
    if (typeof record.instance.updateConfig === 'function') {
      updateResult = await record.instance.updateConfig(cloneJson(nextConfig, {}), cloneJson(patch, {}));
    }
    if (Object.hasOwn(patch, 'backend') || Object.hasOwn(patch, 'computerBackendMode') || updateResult?.reload) {
      return reload();
    }
    const snapshot = getSnapshot();
    try {
      onStatusChanged(snapshot);
    } catch {}
    return snapshot;
  }

  async function runPluginAction(id, actionId, payload) {
    await ensureStoreLoaded();
    for (const record of records) {
      await resolveRecordInstance(record);
    }
    const record = findRecord(id);
    if (!record?.instance) {
      throw new Error(`Unknown plugin: ${id}`);
    }
    if (typeof record.instance.runAction !== 'function') {
      throw new Error(`Plugin ${id} does not support actions`);
    }
    return record.instance.runAction(actionId, payload, makeContext(id));
  }

  async function installPlugin({ manifest, files, sourceDir, source = 'marketplace', registryUrl = null } = {}) {
    if (closed) throw new Error('Plugin host is closed');
    if (!profile) throw new Error('Profile directory is required to install plugins');
    const loader = await getSdkLoader();
    if (!loader) throw new Error('Plugin SDK loader is unavailable');
    await ensureStoreLoaded();
    for (const record of builtinRecords) {
      await resolveRecordInstance(record);
    }
    const targetId = manifest?.id;
    if (targetId && builtinRecords.some(r => (r.instance?.id ?? r.factory?.id) === targetId)) {
      throw new Error(`Cannot overwrite built-in plugin: ${targetId}`);
    }
    const installed = sourceDir
      ? await loader.installPluginFromDir({ profile, sourceDir })
      : await loader.installPluginBundle({ profile, manifest, files, source, registryUrl });
    store.enabled[installed.id] = true;
    await persistStore();
    const snapshot = await reload();
    return {
      ok: true,
      plugin: snapshot.plugins.find(p => p.id === installed.id) ?? null,
      snapshot,
    };
  }

  async function uninstallPlugin(pluginId) {
    if (closed) throw new Error('Plugin host is closed');
    if (!profile) throw new Error('Profile directory is required to uninstall plugins');
    const loader = await getSdkLoader();
    if (!loader) throw new Error('Plugin SDK loader is unavailable');
    await ensureStoreLoaded();
    for (const record of records) {
      await resolveRecordInstance(record);
    }
    if (builtinRecords.some(r => (r.instance?.id ?? r.factory?.id) === pluginId)) {
      throw new Error(`Built-in plugin "${pluginId}" cannot be uninstalled`);
    }
    const record = findRecord(pluginId);
    if (record) {
      await deactivateRecord(record, { closeInstance: true });
    }
    await loader.uninstallPluginDir({ profile, pluginId });
    delete store.enabled[pluginId];
    delete store.config[pluginId];
    await persistStore();
    const snapshot = await reload();
    return { ok: true, pluginId, snapshot };
  }

  async function readPluginUiAsset(pluginId, assetPath = '/') {
    const record = findRecord(pluginId);
    if (!record?.instance || typeof record.instance.readUiAsset !== 'function') {
      return null;
    }
    return record.instance.readUiAsset(assetPath);
  }

  async function handlePluginCommand(pluginId, command, args, options) {
    if (closed) {
      throw new Error('Plugin host is closed');
    }
    if (pluginId === '__host__') {
      if (command === 'plugin.install') return installPlugin(args ?? {});
      if (command === 'plugin.uninstall') return uninstallPlugin(args?.pluginId);
      if (command === 'plugin.toggle') return setPluginEnabled(args?.pluginId, args?.enabled === true);
      if (command === 'plugin.ui.asset') return readPluginUiAsset(args?.pluginId, args?.assetPath);
      throw new Error(`Unknown host plugin command: ${command}`);
    }
    const record = findRecord(pluginId);
    if (!record?.instance) {
      throw new Error(`Unknown plugin: ${pluginId}`);
    }
    if (!isPlatformSupported(record.instance, platform) || !isPluginEnabled(record.instance) || !record.active) {
      throw new Error(`Plugin ${pluginId} is disabled or inactive`);
    }
    if (typeof record.instance.handleCommand !== 'function') {
      throw new Error(`Plugin ${pluginId} does not support commands`);
    }
    return record.instance.handleCommand(command, args, options);
  }

  function stopBackground() {
    for (const record of records) {
      if (!record.active || !record.instance) continue;
      try {
        record.instance.stop?.();
      } catch {}
    }
    try {
      onStatusChanged(getSnapshot());
    } catch {}
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const record of records) {
      record.active = false;
      record.started = false;
      record.tools = [];
      try {
        record.instance?.close?.();
      } catch {}
    }
    currentTools = [];
    ownerByTool.clear();
    eventListeners.clear();
  }

  const computer = {
    get tools() {
      return [...currentTools];
    },
    getPlugins,
    call: async (request, options) => {
      if (closed) {
        return { status: 'failed', error: 'Plugin host is closed' };
      }
      const target = ownerByTool.get(request?.toolId);
      if (!target) {
        return { status: 'failed', error: 'Unknown computer capability' };
      }
      return target.call(request, options);
    },
    handleCommand: (pluginId, command, args, options) => handlePluginCommand(pluginId, command, args, options),
    onPluginEvent: listener => {
      if (typeof listener !== 'function') return () => {};
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },
    disconnected: () => {
      stopBackground();
    },
    close,
  };

  return {
    computer,
    reload,
    getSnapshot,
    getPlugin: id => getPlugins().find(plugin => plugin.id === id),
    getPluginStatus: id => {
      const record = findRecord(id);
      if (!record?.instance) return undefined;
      if (typeof record.instance.getStatus === 'function') {
        return cloneJson(record.instance.getStatus(), null);
      }
      return formatPluginSnapshot(record)?.status;
    },
    setPluginEnabled,
    updatePluginConfig,
    runPluginAction,
    installPlugin,
    uninstallPlugin,
    readPluginUiAsset,
    handlePluginCommand,
    stopBackground,
    close,
  };
}
