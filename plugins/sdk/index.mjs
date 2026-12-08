import path from 'node:path';

export const PLUGIN_API_VERSION = 1;
export const TOOL_NAMESPACE_PREFIX = 'plg_';
export const RESERVED_PLUGIN_IDS = new Set(['__host__', 'system', 'core', 'marketplace']);

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/;
const CATEGORY_SET = new Set(['development', 'automation', 'productivity', 'utilities', 'ai', 'other']);
const PLATFORM_SET = new Set(['darwin', 'win32', 'linux']);
const MAX_PLUGIN_FILES = 40;
const MAX_BUNDLE_BYTES = 2 * 1024 * 1024;
const RAW_TOOL_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
const NAMESPACED_TOOL_RE = /^plg_[a-z][a-z0-9_]{1,63}$/;

export function normalizePluginId(raw) {
  if (typeof raw !== 'string') return '';
  const id = raw.trim().toLowerCase();
  if (!PLUGIN_ID_RE.test(id) || RESERVED_PLUGIN_IDS.has(id)) return '';
  return id;
}

export function normalizeRelativeAssetPath(rawPath) {
  if (typeof rawPath !== 'string') throw new Error('Invalid plugin file path');
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\\') || trimmed.includes('\0') || trimmed.startsWith('/')) {
    throw new Error(`Invalid relative plugin path: ${rawPath}`);
  }
  const normalized = path.posix.normalize(trimmed).replace(/^\.\//, '');
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Path traversal rejected: ${rawPath}`);
  }
  return normalized;
}

export function namespaceToolName(pluginId, rawName) {
  const cleanPlugin = normalizePluginId(pluginId);
  if (!cleanPlugin) throw new Error(`Invalid plugin id for tool namespace: ${pluginId}`);
  const cleanRaw = typeof rawName === 'string' ? rawName.trim() : '';
  if (!RAW_TOOL_RE.test(cleanRaw)) {
    throw new Error(`Invalid tool name "${rawName}" for plugin ${cleanPlugin}`);
  }
  const safeSlug = cleanPlugin.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const prefix = `${TOOL_NAMESPACE_PREFIX}${safeSlug}_`;
  const candidate = cleanRaw.startsWith(prefix) ? cleanRaw : `${prefix}${cleanRaw.toLowerCase()}`;
  const clamped = candidate.slice(0, 67);
  if (!NAMESPACED_TOOL_RE.test(clamped)) {
    throw new Error(`Namespaced tool name "${clamped}" does not match platform rules`);
  }
  return clamped;
}

function normalizeTextOrLocalized(value, maxLen, fieldName, { required = false } = {}) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (required && !trimmed) throw new Error(`${fieldName} is required`);
    if (trimmed.length > maxLen) throw new Error(`${fieldName} exceeds ${maxLen} characters`);
    return trimmed;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const out = {};
    for (const k of ['zh', 'en']) {
      if (typeof value[k] === 'string' && value[k].trim()) {
        const s = value[k].trim();
        if (s.length > maxLen) throw new Error(`${fieldName}.${k} exceeds ${maxLen} characters`);
        out[k] = s;
      }
    }
    if (required && Object.keys(out).length === 0) throw new Error(`${fieldName} is required`);
    return out;
  }
  if (required) throw new Error(`${fieldName} is required`);
  return '';
}

function sanitizeCategory(raw) {
  if (typeof raw !== 'string') return 'other';
  const low = raw.trim().toLowerCase();
  return CATEGORY_SET.has(low) ? low : 'other';
}

function sanitizeTags(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const tag of raw) {
    if (typeof tag !== 'string') continue;
    const clean = tag.trim().slice(0, 32);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 16) break;
  }
  return out;
}

function sanitizePermissions(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { network: [], filesystem: 'none', shell: false };
  }
  const network = [];
  if (Array.isArray(raw.network)) {
    for (const item of raw.network.slice(0, 30)) {
      if (typeof item !== 'string' || !item.trim()) continue;
      const u = new URL(item.trim());
      if (u.protocol !== 'https:') throw new Error('Plugin network permission origin must use https:');
      if (!network.includes(u.origin)) network.push(u.origin);
    }
  }
  const fsPerm = ['none', 'workspace', 'profile'].includes(raw.filesystem) ? raw.filesystem : 'none';
  return {
    network,
    filesystem: fsPerm,
    shell: raw.shell === true,
  };
}

export function validatePluginManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Plugin manifest must be a JSON object');
  }
  const id = normalizePluginId(raw.id);
  if (!id) throw new Error(`Invalid or reserved plugin id: ${raw.id}`);

  const apiVersion = raw.apiVersion === undefined ? PLUGIN_API_VERSION : Number(raw.apiVersion);
  if (apiVersion !== PLUGIN_API_VERSION) {
    throw new Error(`Unsupported plugin apiVersion: ${raw.apiVersion} (expected ${PLUGIN_API_VERSION})`);
  }

  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid semver plugin version: ${raw.version}`);
  }

  const name = normalizeTextOrLocalized(raw.name, 120, 'manifest.name', { required: true });
  const description = normalizeTextOrLocalized(raw.description ?? '', 1000, 'manifest.description');
  const entry = normalizeRelativeAssetPath(raw.entry);
  if (!/\.m?js$/i.test(entry)) {
    throw new Error('manifest.entry must point to an .mjs or .js module');
  }

  const platforms = Array.isArray(raw.platforms) && raw.platforms.length > 0
    ? raw.platforms.filter(p => PLATFORM_SET.has(p))
    : ['darwin', 'win32', 'linux'];
  if (platforms.length === 0) throw new Error('manifest.platforms contains no supported OS');

  let ui;
  if (raw.ui && typeof raw.ui === 'object' && !Array.isArray(raw.ui)) {
    const uiEntry = normalizeRelativeAssetPath(raw.ui.entry);
    ui = {
      entry: uiEntry,
      ...(raw.ui.title !== undefined ? { title: normalizeTextOrLocalized(raw.ui.title, 120, 'manifest.ui.title') } : {}),
    };
  }

  const slot = typeof raw.slot === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(raw.slot.trim())
    ? raw.slot.trim()
    : 'extension';

  return {
    id,
    apiVersion: PLUGIN_API_VERSION,
    version,
    name,
    description,
    entry,
    category: sanitizeCategory(raw.category),
    tags: sanitizeTags(raw.tags),
    author: typeof raw.author === 'string' ? raw.author.trim().slice(0, 120) : 'Community',
    ...(typeof raw.homepage === 'string' && /^https:\/\//i.test(raw.homepage.trim())
      ? { homepage: raw.homepage.trim().slice(0, 512) }
      : {}),
    ...(typeof raw.license === 'string' && raw.license.trim() ? { license: raw.license.trim().slice(0, 64) } : {}),
    ...(typeof raw.icon === 'string' && raw.icon.trim() ? { icon: raw.icon.trim() } : {}),
    experimental: raw.experimental === true,
    platforms,
    slot,
    permissions: sanitizePermissions(raw.permissions),
    ...(ui ? { ui } : {}),
    ...(Array.isArray(raw.actions) ? { actions: raw.actions.slice(0, 16) } : {}),
    ...(raw.settingsSchema !== undefined ? { settingsSchema: raw.settingsSchema } : {}),
  };
}

export function sanitizePluginFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('Plugin bundle must contain at least one file');
  }
  if (files.length > MAX_PLUGIN_FILES) {
    throw new Error(`Plugin bundle exceeds ${MAX_PLUGIN_FILES} files`);
  }
  let totalBytes = 0;
  const seen = new Set();
  const normalized = [];

  for (const file of files) {
    if (!file || typeof file !== 'object') throw new Error('Invalid bundle file entry');
    const rel = normalizeRelativeAssetPath(file.path);
    if (seen.has(rel)) throw new Error(`Duplicate file in plugin bundle: ${rel}`);
    seen.add(rel);

    const encoding = file.encoding === 'base64' ? 'base64' : 'utf8';
    const rawContent = typeof file.content === 'string' ? file.content : '';
    const buf = Buffer.from(rawContent, encoding);
    totalBytes += buf.length;
    if (totalBytes > MAX_BUNDLE_BYTES) {
      throw new Error(`Plugin bundle exceeds ${MAX_BUNDLE_BYTES} bytes limit`);
    }
    normalized.push({ path: rel, buf });
  }
  return normalized;
}

export function defineTool({ name, description, inputSchema, hints } = {}) {
  if (typeof name !== 'string' || !RAW_TOOL_RE.test(name.trim())) {
    throw new Error(`defineTool requires a valid tool name: ${name}`);
  }
  if (typeof description !== 'string' || !description.trim()) {
    throw new Error(`defineTool(${name}) requires a description`);
  }
  return {
    name: name.trim(),
    description: description.trim(),
    inputSchema: inputSchema && typeof inputSchema === 'object' ? inputSchema : { type: 'object', properties: {} },
    ...(hints && typeof hints === 'object' ? { hints } : {}),
  };
}

export function definePlugin(spec) {
  if (!spec || typeof spec !== 'object') {
    throw new Error('definePlugin requires a plugin specification object');
  }
  if (typeof spec.setup !== 'function' && typeof spec.start !== 'function' && !Array.isArray(spec.tools)) {
    throw new Error('definePlugin requires setup(ctx), start(ctx), or tools[]');
  }
  return spec;
}
